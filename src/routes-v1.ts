/** Unprefixed compatibility routes retained for evidenced or uncertain callers. */

import { HttpError, json } from "./http.js";
import { defineRoute } from "./router.js";
import { mcpRoute } from "./mcp.js";
import { listFiles } from "./misc-routes.js";
import { OPENCODE_COMPAT_VERSION } from "./route-services.js";
import { route, type RouteContext } from "./route-context.js";

async function mcp({ services, method, path, directory, req, res }: RouteContext): Promise<undefined | false> {
  const result = await mcpRoute(services, method, path, directory, () => services.body(req));
  if (!result) return false;
  json(res, result.status, result.body);
}

// V1 compares the literal session ID, and must report an unknown session before decoding a nested message ID.
const legacyID = ({ path }: RouteContext) => path.split("/")[2]!;
const legacyResource = defineRoute<RouteContext>((ctx) => {
  const id = legacyID(ctx);
  if (!ctx.services.sessions.get(id)) throw new HttpError(404, "NotFoundError", `session not found: ${id}`);
});

export const v1Routes = [
  route("GET", "/global/health", ({ res }) => {
    json(
      res,
      200,
      OPENCODE_COMPAT_VERSION === null ? { healthy: true } : { healthy: true, version: OPENCODE_COMPAT_VERSION },
    );
  }),
  route("GET", "/global/upgrade", () => {
    throw new HttpError(409, "UnsupportedError", "Upgrade antechamber with the upgrade CLI command.");
  }),
  route("GET", "/mcp", mcp),
  route("POST", "/mcp/*", mcp),
  ...["connect", "disconnect", "auth"].map((action) =>
    route(["POST", "DELETE"], `/mcp/?/${action}`, () => {
      throw new HttpError(
        400,
        "UnsupportedError",
        "Not supported with OmO; configure MCP and session directories in OmO",
      );
    }),
  ),
  route("GET", "/file", async ({ res, url, directory }) => {
    json(res, 200, await listFiles(url, directory));
  }),
  ...["/skill", "/formatter"].map((path) =>
    route("GET", path, ({ res }) => {
      json(res, 200, []);
    }),
  ),
  legacyResource("GET", "/session/?/diff", async (ctx) => {
    json(ctx.res, 200, await ctx.services.sessions.diff(legacyID(ctx)));
  }),
  legacyResource("GET", "/session/?/children", (ctx) => {
    const sessionID = legacyID(ctx);
    json(
      ctx.res,
      200,
      ctx.services.sessions.list(ctx.directory).filter((candidate) => candidate.parentID === sessionID),
    );
  }),
  legacyResource("GET", "/session/?/message/:messageID", (ctx, params) => {
    const sessionID = legacyID(ctx);
    const { messageID } = params;
    const found = ctx.services.sessions.messages(sessionID)?.find((candidate) => candidate.info.id === messageID);
    if (!found) throw new HttpError(404, "NotFoundError", `message not found: ${messageID}`);
    json(ctx.res, 200, found);
  }),
];
