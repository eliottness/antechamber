import { catalogFingerprint, loadCatalog, type Catalog } from "./catalog.js";
import type { PiRpcClient } from "./pi-rpc.js";
import type { RouteServices } from "./route-services.js";
import { HttpError } from "./http.js";
import { getCommands } from "./session-commands.js";

/** The agent reads behind the cache; injected so tests can gate them. */
export interface CatalogLoaders {
  readonly catalog: typeof loadCatalog;
  readonly commands: typeof getCommands;
}

const shuttingDown = () => new HttpError(503, "ServiceUnavailableError", "antechamber is shutting down");

/** Catalog and command baselines are never populated by a background timer. */
export class CatalogCache {
  private catalogPromise: Promise<Catalog> | undefined;
  private catalogExpiresAt = 0;
  private catalogColdExpiresAt = 0;
  private readonly commandSnapshots = new Map<string, Awaited<ReturnType<typeof getCommands>>>();
  private readonly commandColdReads = new Map<string, { expiresAt: number; promise: ReturnType<typeof getCommands> }>();
  private readonly pendingRefreshes = new Set<Promise<void>>();
  /** Every catalog and command read in flight, foreground or not: each may own an agent process. */
  private readonly reads = new Set<Promise<unknown>>();
  private draining = false;
  /** The last catalog a read returned successfully, which shutdown can still answer with. */
  private loaded: Catalog | undefined;

  constructor(
    private readonly defaultDirectory: string,
    private readonly liveClient: (directory: string) => PiRpcClient | undefined,
    private readonly broadcast: RouteServices["broadcast"],
    private readonly load: CatalogLoaders = { catalog: loadCatalog, commands: getCommands },
  ) {}

  catalog(
    directory = this.defaultDirectory,
    client?: PiRpcClient,
    mode: "cached" | "read" | "settled" = "cached",
  ): Promise<Catalog> {
    // Once shutdown starts, a read answers from the last catalog loaded successfully instead of starting an agent
    // that could outlive it, or fails: an empty or failed first read would read as "no models", which OpenChamber
    // caches.
    if (this.draining) return this.loaded === undefined ? Promise.reject(shuttingDown()) : Promise.resolve(this.loaded);
    // A live session's agent can only refresh an existing snapshot: its get_state reports that session's
    // selected model, so the first snapshot (and the configured default) always comes from a fresh agent.
    const pi = this.catalogPromise === undefined ? undefined : (client ?? this.liveClient(directory));
    if (
      this.catalogPromise !== undefined &&
      (this.catalogExpiresAt === Infinity ||
        (mode !== "settled" &&
          (Date.now() < this.catalogExpiresAt ||
            (pi === undefined && (mode === "cached" || Date.now() < this.catalogColdExpiresAt)))))
    )
      return this.catalogPromise;
    const previous = this.catalogPromise;
    this.catalogExpiresAt = Infinity;
    this.catalogColdExpiresAt = Date.now() + 60_000;
    this.catalogPromise = (
      pi === undefined || previous === undefined
        ? this.load.catalog(directory)
        : previous.then((last) => this.load.catalog(directory, pi, last))
    )
      .then(async (current) => {
        this.loaded = current;
        this.catalogExpiresAt = Date.now() + 5_000;
        this.catalogColdExpiresAt = Date.now() + 60_000;
        if (previous !== undefined) {
          const last = await previous;
          if (catalogFingerprint(last) !== catalogFingerprint(current)) {
            this.broadcast(directory, { type: "provider.updated", properties: {} });
            this.broadcast(directory, { type: "model.updated", properties: {} });
          }
        }
        return current;
      })
      .catch((err: unknown) => {
        this.catalogExpiresAt = Date.now() + 5_000;
        console.error("[catalog] failed to load models from pi:", err);
        if (previous === undefined) {
          // An unsuccessful first read established no snapshot to rate-limit or refresh.
          this.catalogPromise = undefined;
          this.catalogColdExpiresAt = 0;
        }
        return previous ?? { providers: [], defaults: {} };
      });
    return this.track(this.catalogPromise);
  }

  async commands(directory: string, client?: PiRpcClient, refresh = false): ReturnType<typeof getCommands> {
    const pi = client ?? this.liveClient(directory);
    if (this.draining) {
      // Only a list that was read successfully, ahead of the cold cache: a cold read may hold a failed refresh.
      const known = this.commandSnapshots.get(directory);
      if (known === undefined) throw shuttingDown();
      return known;
    }
    const cold = this.commandColdReads.get(directory);
    if (pi === undefined && cold !== undefined && Date.now() < cold.expiresAt) return cold.promise;
    const request = this.track(this.load.commands(directory, pi, refresh));
    if (pi === undefined) this.commandColdReads.set(directory, { expiresAt: Date.now() + 60_000, promise: request });
    const commands = await request;
    const previous = this.commandSnapshots.get(directory);
    this.commandSnapshots.set(directory, commands);
    this.commandColdReads.set(directory, { expiresAt: Date.now() + 60_000, promise: Promise.resolve(commands) });
    if (previous !== undefined && JSON.stringify(previous) !== JSON.stringify(commands))
      this.broadcast(directory, { type: "command.updated", properties: {} });
    return commands;
  }

  settled(directory: string, client: PiRpcClient): void {
    const reads = [
      ...(this.catalogPromise === undefined ? [] : [this.catalog(directory, client, "settled")]),
      ...(this.commandSnapshots.has(directory) ? [this.commands(directory, client, true)] : []),
    ];
    if (reads.length > 0) {
      const refresh = Promise.all(reads)
        .then(() => undefined)
        .catch((error: unknown) => console.error("[catalog] live refresh failed:", error));
      this.pendingRefreshes.add(refresh);
      void refresh.finally(() => this.pendingRefreshes.delete(refresh));
    }
  }

  private track<T>(read: Promise<T>): Promise<T> {
    this.reads.add(read);
    void read.then(
      () => this.reads.delete(read),
      () => this.reads.delete(read),
    );
    return read;
  }

  /** Stops starting reads and waits for every read in flight, so no catalog or command agent outlives shutdown.
   * Snapshots stay: requests admitted before the listener closes still read them. */
  async dispose(): Promise<void> {
    this.draining = true;
    await Promise.allSettled([...this.pendingRefreshes, ...this.reads]);
  }
}
