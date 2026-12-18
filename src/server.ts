/** HTTP composition root: owns the listening socket and the lifetimes of its services. */
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { BranchWatcher } from "./branch-watcher.js";
import { CatalogCache } from "./catalog-cache.js";
import { EventHub } from "./event-hub.js";
import { FileWatchRegistry } from "./file-watch.js";
import { Http, HttpError } from "./http.js";
import { LatencyMonitor } from "./latency.js";
import { disposeMcpAgents, mcpSurfacesChanged } from "./mcp.js";
import { debugLog } from "./misc-routes.js";
import { requestDirectory } from "./request-directory.js";
import type { RouteServices } from "./route-services.js";
import { dispatch } from "./router.js";
import { v1Routes } from "./routes-v1.js";
import { v2Routes } from "./routes-v2.js";
import { SessionManager } from "./sessions.js";
import { TextGeneration } from "./text-generation.js";
import { handleWorkStatus } from "./routes-work-status.js";

export { isLoopbackHost, serverPassword } from "./http.js";

interface AdapterServerOptions {
  port: number;
  host: string;
  /** Fallback directory when requests carry no ?directory= param. */
  defaultDirectory: string;
}

export class AdapterServer {
  private server: Server;
  private sessions: SessionManager;
  private readonly events: EventHub;
  private readonly cache: CatalogCache;
  private readonly branches: BranchWatcher;
  private readonly services: RouteServices;
  private readonly projectDirectories = new Set<string>();
  private readonly textGeneration = new TextGeneration();
  private readonly latency = new LatencyMonitor();
  private stopping = false;
  private actualPort: number | undefined;
  /** Bearer token for the `/antechamber/work-status` routes, published in the run record for the OmO Work extension. */
  readonly extensionToken = randomBytes(32).toString("base64url");
  private readonly http = new Http(() => this.url, this.extensionToken);

  constructor(private readonly options: AdapterServerOptions) {
    const publish: RouteServices["broadcast"] = (directory, event) => {
      if (event.type === "session.idle" && !this.stopping) {
        const session = this.sessions.get(event.properties.sessionID);
        if (session?.pi) this.cache.settled(session.info.directory, session.pi);
      }
      if (
        (event.type === "session.created" || event.type === "session.moved") &&
        !this.projectDirectories.has(directory)
      ) {
        this.projectDirectories.add(directory);
        const now = Date.now();
        publish(directory, {
          type: "project.updated",
          properties: {
            id: directory,
            canonical: directory,
            time: { created: now, updated: now, active: now },
            sandboxes: [],
            vcs: "git",
          },
        });
      }
      this.events.broadcast(directory, event);
    };
    this.projectDirectories.add(options.defaultDirectory);
    this.events = new EventHub(
      options,
      (id) => this.sessions.monitors.owns(id),
      this.http,
      () => this.url,
    );
    this.cache = new CatalogCache(options.defaultDirectory, (dir) => this.sessions.liveClient(dir), publish);
    this.branches = new BranchWatcher(publish);
    this.sessions = new SessionManager(publish, undefined, options.defaultDirectory);
    this.sessions.onMcpSurfacesChanged = () => mcpSurfacesChanged(publish);
    const owner = this;
    this.services = {
      get sessions() {
        return owner.sessions;
      },
      defaultDirectory: options.defaultDirectory,
      get url() {
        return owner.url;
      },
      body: (req) => this.http.body(req),
      catalog: (dir, refresh) => this.cache.catalog(dir, undefined, refresh ? "read" : "cached"),
      broadcast: publish,
      fileWatches: new FileWatchRegistry(publish),
      commands: (dir) => this.cache.commands(dir),
      vcsBranch: (dir) => this.branches.current(dir),
      textGeneration: this.textGeneration,
    };
    this.server = createServer((req, res) => void this.route(req, res));
    this.server.on("upgrade", (req, socket) => this.events.upgrade(req, socket));
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.options.port, this.options.host, () => resolve());
    });
    const addr = this.server.address();
    this.actualPort = typeof addr === "object" && addr !== null ? addr.port : this.options.port;
    this.latency.start();
  }

  get url(): string {
    const port = this.actualPort ?? this.options.port;
    const host =
      this.options.host.includes(":") && !this.options.host.startsWith("[")
        ? `[${this.options.host}]`
        : this.options.host;
    return `http://${host}:${port}`;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.branches.stop();
    this.latency.stop();
    // The release order: text generation, then the live catalog refreshes, then the branch watchers.
    await this.textGeneration.dispose();
    await this.cache.dispose();
    await this.branches.dispose();
    // Stop admission before ending SSE: its clients can reconnect while the
    // session RPC groups and private task hosts are still being disposed.
    const closed = new Promise<void>((resolve) => this.server.close(() => resolve()));
    this.events.dispose();
    this.services.fileWatches.close();
    try {
      await Promise.all([this.sessions.disposeAll(), disposeMcpAgents()]);
    } finally {
      // An in-flight HTTP request must not hold shutdown open after teardown.
      this.server.closeAllConnections();
      await closed;
    }
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    debugLog(`[http] ${req.method} ${(req.url ?? "/").split("?")[0]}`);
    await this.latency.request(req, res, () => this.http.route(req, res, () => this.handle(req, res)));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = req.method ?? "GET";
    const selected = requestDirectory(req, url);
    const directory = selected ?? this.options.defaultDirectory;
    if (method === "GET" && (path === "/api/event" || path === "/api/global/event")) {
      this.events.subscribe(req, res, selected);
      return;
    }
    if (path.startsWith("/antechamber/work-status/")) {
      await handleWorkStatus(this.sessions, req, res, url, method);
      return;
    }
    const context = {
      services: this.services,
      req,
      res,
      url,
      path,
      method,
      directory,
      withLocation: (data: unknown) => ({ location: { directory }, data }),
    };
    const routes = path === "/api" || path.startsWith("/api/") ? v2Routes : v1Routes;
    if (!(await dispatch(routes, context, method, path)))
      throw new HttpError(404, "NotFoundError", `no route: ${method} ${path}`);
  }
}
