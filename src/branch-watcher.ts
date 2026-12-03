import { execFile } from "node:child_process";
import { watch, type FSWatcher } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { promisify } from "node:util";
import type { RouteServices } from "./route-services.js";

/** Serialize HEAD reads per directory; no pending lookup can install a watcher after disposal. */
export class BranchWatcher {
  private readonly branchSnapshots = new Map<string, string | undefined>();
  private readonly branchWatchers = new Map<string, Promise<FSWatcher | undefined>>();
  private readonly branchChecks = new Map<string, Promise<void>>();
  private stopping = false;

  constructor(private readonly broadcast: RouteServices["broadcast"]) {}
  private watchBranch(directory: string): Promise<FSWatcher | undefined> {
    if (this.stopping) return Promise.resolve(undefined);
    const existing = this.branchWatchers.get(directory);
    if (existing !== undefined) return existing;
    const pending = promisify(execFile)("git", ["rev-parse", "--git-path", "HEAD"], {
      cwd: directory,
      timeout: 3000,
    })
      .then(({ stdout }) => {
        if (this.stopping) return undefined;
        const head = resolve(directory, stdout.trim());
        const watcher = watch(dirname(head), (_event, name) => {
          if (this.stopping || (name !== null && name.toString() !== basename(head))) return;
          void this.current(directory);
        });
        watcher.on("error", () => {
          watcher.close();
          this.branchWatchers.delete(directory);
        });
        watcher.unref();
        return watcher;
      })
      .catch(() => {
        this.branchWatchers.delete(directory);
        return undefined;
      });
    this.branchWatchers.set(directory, pending);
    return pending;
  }

  current(directory: string): Promise<string | undefined> {
    const pending = this.branchChecks.get(directory) ?? Promise.resolve();
    const current = pending.then(() => this.readBranch(directory));
    this.branchChecks.set(
      directory,
      current.then(() => undefined),
    );
    return current;
  }

  private async readBranch(directory: string): Promise<string | undefined> {
    if (this.stopping) return this.branchSnapshots.get(directory);
    await this.watchBranch(directory);
    let branch: string | undefined;
    try {
      const { stdout } = await promisify(execFile)("git", ["symbolic-ref", "--short", "HEAD"], {
        cwd: directory,
        timeout: 3000,
      });
      branch = stdout.trim() || undefined;
    } catch {
      branch = undefined;
    }
    if (this.branchSnapshots.has(directory) && this.branchSnapshots.get(directory) !== branch)
      this.broadcast(directory, {
        type: "vcs.branch.updated",
        properties: branch === undefined ? {} : { branch },
      });
    this.branchSnapshots.set(directory, branch);
    return branch;
  }

  /** Shutdown has begun: reads answer from the snapshot and no watcher starts, as the server's own flag did. */
  stop(): void {
    this.stopping = true;
  }

  async dispose(): Promise<void> {
    this.stop();
    const watchers = [...this.branchWatchers.values()];
    this.branchWatchers.clear();
    await Promise.all(this.branchChecks.values());
    for (const watcher of await Promise.all(watchers)) watcher?.close();
    // Snapshots stay: a request admitted before the listener closes still answers with the known branch.
    this.branchChecks.clear();
  }
}
