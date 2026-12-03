/** Dispatch a session scope only after resolving its owner. Nested IDs are not touched for unknown sessions. */
import { HttpError } from "./http.js";
import { route, type RouteContext } from "./route-context.js";
import { dispatch } from "./router.js";
import { approvalRoutes, globalApprovalRoutes } from "./routes-v2-approvals.js";
import { catalogRoutes } from "./routes-v2-catalog.js";
import { messageRoutes } from "./routes-v2-messages.js";
import { sessionCollectionRoutes, sessionRoutes } from "./routes-v2-sessions.js";
import { turnRoutes } from "./routes-v2-turns.js";
import { workspaceRoutes } from "./routes-v2-workspace.js";

const resources = [...messageRoutes, ...approvalRoutes, ...sessionRoutes, ...turnRoutes];

async function session(context: RouteContext, { sessionId }: { sessionId: string }, rest: string) {
  const managed = context.services.sessions.get(sessionId);
  if (!managed) throw new HttpError(404, "NotFoundError", `session not found: ${sessionId}`);
  if (!(await dispatch(resources, { ...context, sessionId, managed }, context.method, rest)))
    throw new HttpError(501, "NotImplemented", `${context.method} ${context.path} not implemented`);
}

export const v2Routes = [
  ...catalogRoutes,
  ...workspaceRoutes,
  ...globalApprovalRoutes,
  ...sessionCollectionRoutes,
  route("*", "/api/session/:sessionId", session),
  route("*", "/api/session/:sessionId/*", session),
];
