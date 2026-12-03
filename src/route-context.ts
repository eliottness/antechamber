import type { IncomingMessage, ServerResponse } from "node:http";
import type { RouteServices } from "./route-services.js";
import type { ManagedSession } from "./sessions.js";
import { defineRoute, type RouteFactory } from "./router.js";

export interface RouteContext {
  services: RouteServices;
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  path: string;
  method: string;
  directory: string;
  withLocation: (data: unknown) => { location: { directory: string }; data: unknown };
}

export interface SessionContext extends RouteContext {
  sessionId: string;
  managed: ManagedSession;
}

export const route: RouteFactory<RouteContext> = defineRoute<RouteContext>();
export const sessionRoute: RouteFactory<SessionContext> = defineRoute<SessionContext>();
